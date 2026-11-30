import { useEffect } from 'react'
import type { SessionId } from '@workspace/contracts'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'
import {
  selectSessionDetailSync,
  useSessionDetailSyncStore,
} from '@/lib/chat-session/state/session-detail-sync-store'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'

/** Starts the selected conversation's stream before either host replaces its shown conversation. */
export function useSessionReady(transport: ChatSessionRuntime, sessionId: SessionId | null) {
  const detailSynced = useChatProjectionStore(
    (state) =>
      sessionId !== null &&
      selectChatProjectionSlice(state, transport.environmentId).sessionById[sessionId]
        ?.detailSynced === true,
  )
  const connectionFailed = useSessionDetailSyncStore((state) => {
    const sync = selectSessionDetailSync(
      state,
      sessionId ? { environmentId: transport.environmentId, sessionId } : null,
    )
    return sync.status === 'blocked' || sync.attempt > 0
  })
  useEffect(() => {
    if (!sessionId || transport.closed) return
    return transport.retainSessionDetail(sessionId)
  }, [transport, sessionId])
  // A failed stream must reveal its own connection notice so a hold cannot hide the failure.
  return sessionId === null || detailSynced || connectionFailed || transport.closed
}
