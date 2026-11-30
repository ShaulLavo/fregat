import { confirmedEnvironmentId } from '@/lib/environments/state/domain'
import { canonicalServerOrigin } from '@workspace/client-core/transport/client'
import { environmentClientFor } from '@/lib/environments/client'
import type { ChatTransport } from '@/lib/chat-session/transport/chat-transport'
import { fetchOrchestrationSessionDetailSnapshotHttp } from '@/lib/chat-session/transport/orchestration-http-snapshots'
import {
  createOrchestrationRpcClient,
  type WebOrchestrationRpcClientOptions,
} from '@/lib/chat-session/transport/orchestration-rpc-client'
import { createOrchestrationRpcClosedError } from '@workspace/client-core/transport/structured-errors'

export function createChatTransport(
  origin: string,
  options: Omit<WebOrchestrationRpcClientOptions, 'origin'> = {},
): ChatTransport {
  origin = canonicalServerOrigin(origin)
  const environmentId = confirmedEnvironmentId(origin)
  const client = environmentClientFor(origin)
  const rpc = createOrchestrationRpcClient({ ...options, origin })
  const lifetime = new AbortController()
  return {
    environmentId,
    signal: lifetime.signal,
    get closed() {
      return rpc.closed
    },
    close() {
      if (rpc.closed) return
      lifetime.abort(createOrchestrationRpcClosedError())
      rpc.close()
    },
    dispatchCommand: rpc.dispatchCommand.bind(rpc),
    replayEvents: rpc.replayEvents.bind(rpc),
    shellStream: rpc.shellStream.bind(rpc),
    sessionDetailPage: rpc.sessionDetailPage.bind(rpc),
    sessionDetailStream: rpc.sessionDetailStream.bind(rpc),
    async sessionDetailSnapshot(sessionId) {
      lifetime.signal.throwIfAborted()
      confirmedEnvironmentId(origin)
      const snapshot = await fetchOrchestrationSessionDetailSnapshotHttp(
        sessionId,
        client,
        lifetime.signal,
      )
      confirmedEnvironmentId(origin)
      return snapshot
    },
  }
}
