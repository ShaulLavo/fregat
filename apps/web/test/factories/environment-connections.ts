import type { Machines } from '@workspace/contracts'
import { createEnvironmentConnections } from '@/state/environment-connections'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'

export function createTestEnvironmentConnections(
  machines: Machines = {},
  createTransport?: (origin: string) => ChatSessionRuntime,
) {
  const connections = createEnvironmentConnections(
    createTransport ? { createTransport } : undefined,
  )
  connections.configureMachines(machines)
  return connections
}
