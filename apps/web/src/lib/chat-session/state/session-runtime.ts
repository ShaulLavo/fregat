import {
  createChatOwner,
  type ChatConnectionState,
  type ChatOwner,
  type ChatWakeSource,
} from '@workspace/client-core/chat/owner'
import { canonicalServerOrigin } from '@workspace/client-core/transport/client'
import { environmentClientFor } from '@/lib/environments/client'
import { confirmedEnvironmentId } from '@/lib/environments/state/domain'
import { queryClientFor } from '@/lib/environments/state/query-clients'
import { toConnectionError } from '@/lib/errors/client-error-taxonomy'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'
import { discardTimelineReloadForSessions } from '@/lib/chat-session/state/timeline-reload-storage'
import {
  createOrchestrationRpcClient,
  type WebOrchestrationRpcClientOptions,
} from '@/lib/chat-session/transport/orchestration-rpc-client'

export type ChatSessionRuntime = ChatOwner

export type CreateChatSessionRuntimeOptions = Omit<WebOrchestrationRpcClientOptions, 'origin'> & {
  readonly onPhaseChange?: (state: ChatConnectionState) => void
  readonly detailIdleGraceMs?: number
  readonly maxRetainedDetails?: number
}

/** Creates the single shared `ChatOwner` for one confirmed Web environment connection. */
export function createChatSessionRuntime(
  origin: string,
  options: CreateChatSessionRuntimeOptions = {},
): ChatSessionRuntime {
  const canonicalOrigin = canonicalServerOrigin(origin)
  const environmentId = confirmedEnvironmentId(canonicalOrigin)
  const rpc = createOrchestrationRpcClient({ ...options, origin: canonicalOrigin })
  const initialProjection = selectChatProjectionSlice(
    useChatProjectionStore.getState(),
    environmentId,
  )

  return createChatOwner({
    client: environmentClientFor(canonicalOrigin),
    environmentId,
    queryClient: queryClientFor(canonicalOrigin),
    rpc,
    initialProjection,
    awaitDispatchFence: false,
    detailIdleGraceMs: options.detailIdleGraceMs,
    maxRetainedDetails: options.maxRetainedDetails,
    isOnline: isBrowserOnline,
    createWakeSource: createBrowserWakeSource,
    toConnectionError,
    onPhaseChange: options.onPhaseChange,
    onResetSessions: (sessionIds) => discardTimelineReloadForSessions(environmentId, sessionIds),
    onProjectionChange: (projection) => {
      useChatProjectionStore.getState().setSlice(environmentId, projection)
    },
    onDispose: () => rpc.close(),
  })
}

function isBrowserOnline() {
  if (typeof navigator === 'undefined') return true
  return navigator.onLine !== false
}

function createBrowserWakeSource(): ChatWakeSource {
  const waiters = new Set<(woke: boolean) => void>()

  const notify = () => {
    for (const settle of Array.from(waiters)) {
      settle(true)
    }
  }
  const notifyIfVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    notify()
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('online', notify)
    window.addEventListener('focus', notify)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', notifyIfVisible)
  }

  return {
    stop: () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', notify)
        window.removeEventListener('focus', notify)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', notifyIfVisible)
      }
      for (const settle of Array.from(waiters)) {
        settle(false)
      }
    },
    wait: (delayMs) => waitForWake(waiters, delayMs),
  }
}

function waitForWake(waiters: Set<(woke: boolean) => void>, delayMs: number | null) {
  return new Promise<boolean>((resolve) => {
    const settle = (woke: boolean) => {
      waiters.delete(settle)
      if (timeoutId !== null) clearTimeout(timeoutId)
      resolve(woke)
    }
    const timeoutId = delayMs === null ? null : setTimeout(() => settle(false), delayMs)
    waiters.add(settle)
  })
}
