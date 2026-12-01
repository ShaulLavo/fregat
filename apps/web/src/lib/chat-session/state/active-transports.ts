import { createStore } from 'zustand/vanilla'
import { readChatShell } from '@workspace/client-core/chat/snapshots'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import {
  orchestrationDispatchResultSchema,
  type ClientOrchestrationCommand,
  type EnvironmentId,
} from '@workspace/contracts'
import * as v from 'valibot'
import { environmentClientFor } from '@/lib/environments/client'
import { confirmedEnvironmentId, confirmedEnvironmentOrigin } from '@/lib/environments/state/domain'
import { unwrapEdenResponse } from '@/lib/environments/eden-events'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'

/** The live ChatOwner per environment; a replaced one is closed before it leaves. */
export const activeTransports = createStore<ReadonlyMap<EnvironmentId, ChatSessionRuntime>>(
  () => new Map(),
)

export function transportFor(environmentId: EnvironmentId) {
  return activeTransports.getState().get(environmentId) ?? null
}

export function registerChatTransport(transport: ChatSessionRuntime) {
  const held = transportFor(transport.environmentId)
  if (held && held !== transport) held.close()
  activeTransports.setState(
    new Map(activeTransports.getState()).set(transport.environmentId, transport),
    true,
  )
  return () => {
    if (transportFor(transport.environmentId) !== transport) return
    transport.close()
  }
}

export function closeChatTransports() {
  for (const transport of activeTransports.getState().values()) transport.close()
  activeTransports.setState(new Map(), true)
}

export async function dispatchCommandForEnvironment(
  environmentId: EnvironmentId,
  command: ClientOrchestrationCommand,
) {
  const origin = confirmedEnvironmentOrigin(environmentId)
  const live = transportFor(environmentId)
  if (live) return live.dispatchCommand(command)
  const client = environmentClientFor(origin)
  const response = await client.orchestration.commands.post(command)
  confirmedEnvironmentId(origin)
  const receipt = v.parse(
    orchestrationDispatchResultSchema,
    unwrapEdenResponse(response, {
      requireData: true,
      normalizeDates: true,
      emptyMessage: 'The session command returned no receipt.',
    }),
  )
  if (
    Array.from(activeTransports.getState().values()).some(
      (transport) => transport.environmentId === environmentId && !transport.closed,
    )
  )
    return receipt

  const snapshot = await readChatShell(client)
  confirmedEnvironmentId(origin)
  useChatProjectionStore.getState().syncShellSnapshot(environmentId, snapshot)
  return receipt
}
