import type { SessionId } from '@workspace/contracts'
import type { EarlierPageObserver } from '@workspace/client-core/chat/earlier-pages'
import { canonicalServerOrigin } from '@workspace/client-core/transport/client'
import { queryClientFor } from '@/lib/environments/state/query-clients'
import { createSessionDetailSubscriptionCache } from '@/lib/chat-session/state/session-detail-subscriptions'
import { createSessionEarlierPageLoader } from '@/lib/chat-session/state/session-earlier-pages'
import type { ChatTransport } from '@/lib/chat-session/transport/chat-transport'
import { createChatTransport } from '@/lib/chat-session/transport/create-chat-transport'
import type { WebOrchestrationRpcClientOptions } from '@/lib/chat-session/transport/orchestration-rpc-client'

export type ChatSessionRuntime = ChatTransport & {
  retainSessionDetail(sessionId: SessionId): () => void
  loadEarlierPage(sessionId: SessionId): Promise<boolean>
  earlierPageObserver(sessionId: SessionId | null): EarlierPageObserver
}

/** Owns retained detail streams and history queries for one confirmed environment connection. */
export function createChatSessionRuntime(
  origin: string,
  options: Omit<WebOrchestrationRpcClientOptions, 'origin'> = {},
): ChatSessionRuntime {
  const canonicalOrigin = canonicalServerOrigin(origin)
  const transport = createChatTransport(canonicalOrigin, options)
  const { environmentId } = transport
  const cache = createSessionDetailSubscriptionCache({ transport, environmentId })
  const pages = createSessionEarlierPageLoader({
    transport,
    environmentId,
    queryClient: queryClientFor(canonicalOrigin),
  })
  return {
    ...transport,
    get closed() {
      return transport.closed
    },
    close() {
      if (transport.closed) return
      cache.disposeAll()
      pages.dispose()
      transport.close()
    },
    retainSessionDetail: cache.retain,
    loadEarlierPage: pages.load,
    earlierPageObserver: pages.observer,
  }
}
