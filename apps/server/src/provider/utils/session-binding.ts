import {
  DEFAULT_RUNTIME_MODE,
  jsonEqual,
  type ModelSelection,
  type ProviderInstanceId,
  type SessionForkSource,
  type SessionId,
  type RuntimeMode,
} from '@workspace/contracts'
import { providerContinuationKey } from '../driver'
import type { ProviderAdapterRegistry } from '../provider-adapter-registry'
import type { ProviderRuntimeBindingWithMetadata } from '../provider-session-directory'
import type { ProviderRuntimeStartPayload } from '../session-payload'
import { sessionIdentityErrors } from '../structured-errors'
import type { ProviderRuntimeEvent, ProviderRuntimeStartInput } from '../types'

export type ProviderBindingMatchInput = {
  fork?: SessionForkSource | null
  providerInstanceId: ProviderInstanceId
  runtimeMode: RuntimeMode
  runtimePayload: ProviderRuntimeStartPayload
  runtimeEpoch: string
  resumeExisting?: boolean
  sessionId: SessionId
}

export function bindingForUpsert(binding: ProviderRuntimeBindingWithMetadata) {
  return {
    adapterKey: binding.adapterKey,
    providerDriverKind: binding.providerDriverKind,
    providerInstanceId: binding.providerInstanceId,
    providerBindingHandle: binding.providerBindingHandle,
    providerConversationMarker: binding.providerConversationMarker,
    runtimeEpoch: binding.runtimeEpoch,
    runtimeMode: binding.runtimeMode,
    sessionId: binding.sessionId,
  }
}

export async function activeProviderBinding(
  adapter: ReturnType<ProviderAdapterRegistry['getByInstance']>,
  binding: ProviderRuntimeBindingWithMetadata,
) {
  if (await boundedProviderOperation(adapter, adapter.hasRuntime({ sessionId: binding.sessionId })))
    return binding

  return null
}

/** A fork that has run natively owns its transcript; only an unrun fork reads its source's. */
export function forkConversationId(
  binding: ProviderRuntimeBindingWithMetadata | null,
  input: { conversationId?: string; sessionId: SessionId },
) {
  if (typeof binding?.providerResumeCursor === 'string') return binding.providerResumeCursor
  if (binding) return input.sessionId
  return input.conversationId ?? input.sessionId
}

/**
 * The binding whose resume cursor the next session may adopt. A cursor is minted by one
 * account inside one driver, so it only travels within the same continuation identity.
 */
export function continuableBinding(
  binding: ProviderRuntimeBindingWithMetadata | null,
  adapter: ReturnType<ProviderAdapterRegistry['getByInstance']>,
  providerInstanceId: ProviderInstanceId,
  options: { modelChanged: boolean } = { modelChanged: false },
) {
  if (!binding) return null

  const bindingKey = providerContinuationKey({
    driverKind: binding.providerDriverKind,
    providerInstanceId: binding.providerInstanceId,
  })
  const nextKey = providerContinuationKey({ driverKind: adapter.driverKind, providerInstanceId })
  if (bindingKey !== nextKey) return null
  if (options.modelChanged && adapter.capabilities.sessionModelSwitch === 'unsupported') return null

  return binding
}

export function bindingModelChanged(
  binding: ProviderRuntimeBindingWithMetadata | null,
  modelSelection: ModelSelection | undefined,
) {
  if (!binding) return false

  return !modelSelectionsEqual(binding.runtimePayload?.modelSelection, modelSelection)
}

export function providerRuntimeStartInput(
  input: ProviderBindingMatchInput,
  payload: ProviderRuntimeStartPayload,
  reusableBinding?: ProviderRuntimeBindingWithMetadata | null,
): ProviderRuntimeStartInput {
  return {
    ...(payload.agent ? { agent: payload.agent } : {}),
    cwd: payload.cwd,
    interactionMode: payload.interactionMode,
    modelSelection: payload.modelSelection,
    providerInstanceId: input.providerInstanceId,
    providerResumeCursor: reusableBinding?.providerResumeCursor ?? null,
    runtimeMode: input.runtimeMode,
    sessionId: input.sessionId,
    runtimeEpoch: input.runtimeEpoch,
    resumeExisting:
      input.resumeExisting === true || Boolean(reusableBinding?.providerBindingHandle),
  }
}

export function bindingUpdateFromRuntimeEvent(event: ProviderRuntimeEvent) {
  if (!('providerInstanceId' in event) || !event.providerInstanceId) return null
  if (!('providerBindingHandle' in event)) return null

  return {
    providerInstanceId: event.providerInstanceId,
    providerBindingHandle: event.providerBindingHandle,
    providerConversationMarker:
      event.type === 'conversation.started' ? event.payload.providerConversationMarker : undefined,
    providerResumeCursor: event.type === 'runtime.started' ? event.payload.resume : undefined,
    runtimeMode: event.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    runtimeEpoch: event.runtimeEpoch,
    sessionId: event.sessionId,
  }
}

export function canReuseProviderBinding(
  binding: ProviderRuntimeBindingWithMetadata | null,
  input: Omit<ProviderBindingMatchInput, 'runtimeEpoch'>,
  adapter: ReturnType<ProviderAdapterRegistry['getByInstance']>,
) {
  if (!binding) return false
  if (binding.adapterKey !== adapter.adapterKey) return false
  if (binding.providerDriverKind !== adapter.driverKind) return false
  if (binding.providerInstanceId !== input.providerInstanceId) return false
  if (binding.runtimeMode !== input.runtimeMode) return false

  const payload = binding.runtimePayload
  if (payload?.cwd !== input.runtimePayload.cwd) return false
  if (payload?.interactionMode !== input.runtimePayload.interactionMode) return false
  if (payload?.runtimeMode && payload.runtimeMode !== input.runtimeMode) return false

  return modelSelectionsEqual(payload?.modelSelection, input.runtimePayload.modelSelection)
}

function modelSelectionsEqual(left: ModelSelection | undefined, right: ModelSelection | undefined) {
  if (!left) return false
  if (!right) return false
  if (left.providerInstanceId !== right.providerInstanceId) return false
  if (left.model !== right.model) return false

  return jsonEqual(left.options ?? null, right.options ?? null)
}

/** Why a routed call cannot proceed: no binding, a binding to a gone instance, or a missing capability. */
export function routeState(routed: { adapter: unknown } | null) {
  if (!routed) return 'no-binding'
  if (!routed.adapter) return 'instance-missing'
  return 'unsupported'
}

export async function boundedProviderOperation<T>(
  adapter: { operationTimeoutMs: number },
  operation: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          sessionIdentityErrors.OPERATION_TIMED_OUT({
            internal: { timeoutMs: adapter.operationTimeoutMs },
          }),
        ),
      adapter.operationTimeoutMs,
    )
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    clearTimeout(timer)
  }
}
