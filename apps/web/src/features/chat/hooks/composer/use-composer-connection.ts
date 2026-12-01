import type { SessionId } from '@workspace/contracts'
import { useStore } from 'zustand'
import { IDLE_SESSION_DETAIL_SYNC } from '@workspace/client-core/chat/owner'

import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { composerConnection } from '@/features/chat/utils/composer/composer-connection'
import { useUnavailableEnvironment } from '@/lib/environments/hooks/use-unavailable-environment'

export function useComposerConnection(transport: ChatSessionRuntime, sessionId: SessionId | null) {
  const unavailable = useUnavailableEnvironment()
  const sync = useStore(transport.store, (state) =>
    sessionId
      ? (state.detailSyncBySessionId[sessionId] ?? IDLE_SESSION_DETAIL_SYNC)
      : IDLE_SESSION_DETAIL_SYNC,
  )

  return composerConnection({ closed: transport.closed, sync, unavailable })
}
