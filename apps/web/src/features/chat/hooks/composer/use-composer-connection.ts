import type { SessionId } from '@workspace/contracts'

import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import {
  selectSessionDetailSync,
  useSessionDetailSyncStore,
} from '@/lib/chat-session/state/session-detail-sync-store'
import { composerConnection } from '@/features/chat/utils/composer/composer-connection'
import { useUnavailableEnvironment } from '@/lib/environments/hooks/use-unavailable-environment'

export function useComposerConnection(transport: ChatSessionRuntime, sessionId: SessionId | null) {
  const unavailable = useUnavailableEnvironment()
  const sync = useSessionDetailSyncStore((state) =>
    selectSessionDetailSync(
      state,
      sessionId ? { environmentId: transport.environmentId, sessionId } : null,
    ),
  )

  return composerConnection({ closed: transport.closed, sync, unavailable })
}
