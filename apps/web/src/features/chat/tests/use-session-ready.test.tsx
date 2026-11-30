import { useSessionReady } from '@/lib/chat-session/hooks/use-session-ready'
import { act, renderHook } from '@testing-library/react'
import { FakeOrchestrationSocket } from '@workspace/client-core/test/orchestration-socket'
import { useHeldUntilReady } from '@/hooks/use-held-until-ready'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { useSessionDetailSyncStore } from '@/lib/chat-session/state/session-detail-sync-store'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { activeServerOrigin } from '@/lib/environments/client'
import { test, expect } from '../../../../test/fixtures'
import { session, shellSnapshot, TEST_ENVIRONMENT_ID } from '../../../../test/factories/chat'
import * as v from 'valibot'
import { sessionIdSchema } from '@workspace/contracts'

test.for(['blocked', 'reconnecting'] as const)(
  'holds the complete loaded subject until selected detail arrives or the stream is %s',
  (status, { client: _client }) => {
    const previous = useChatProjectionStore.getState()
    const previousSync = useSessionDetailSyncStore.getState()
    const alpha = session({ title: 'alpha', detailSynced: true })
    const bravo = session({
      title: 'bravo',
      id: v.parse(sessionIdSchema, 'ba158dd2-aafb-45f7-8d61-f701a86dcd60'),
    })
    const transport = createChatSessionRuntime(activeServerOrigin(), {
      createSocket: () => new FakeOrchestrationSocket(),
    })
    const store = useChatProjectionStore.getState()
    store.syncShellSnapshot(
      TEST_ENVIRONMENT_ID,
      shellSnapshot({
        projects: [alpha.project],
        worktrees: [alpha.worktree],
        sessions: [alpha, bravo],
      }),
    )
    store.syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, {
      session: { ...alpha, deletedAt: null, deletion: null },
      snapshotSequence: 1,
      checkpoints: [],
      proposedPlans: [],
    })
    const view = renderHook(
      (next) => useHeldUntilReady(next, useSessionReady(transport, next.id)),
      {
        initialProps: alpha,
      },
    )
    try {
      expect(view.result.current).toBe(alpha)
      view.rerender(bravo)
      expect(view.result.current).toBe(alpha)
      view.rerender(alpha)
      expect(view.result.current).toBe(alpha)
      view.rerender(bravo)
      act(() =>
        useSessionDetailSyncStore
          .getState()
          .setSessionDetailSync(
            { environmentId: TEST_ENVIRONMENT_ID, sessionId: bravo.id },
            { status, attempt: 1, error: 'Unavailable' },
          ),
      )
      expect(view.result.current).toBe(bravo)
      act(() =>
        useSessionDetailSyncStore
          .getState()
          .clearSessionDetailSync({ environmentId: TEST_ENVIRONMENT_ID, sessionId: bravo.id }),
      )
      view.rerender(alpha)
      view.rerender(bravo)
      expect(view.result.current).toBe(alpha)
      act(() =>
        store.syncSessionDetailSnapshot(TEST_ENVIRONMENT_ID, {
          session: { ...bravo, deletedAt: null, deletion: null },
          snapshotSequence: 2,
          checkpoints: [],
          proposedPlans: [],
        }),
      )
      expect(view.result.current).toBe(bravo)
    } finally {
      view.unmount()
      transport.close()
      useChatProjectionStore.setState(previous, true)
      useSessionDetailSyncStore.setState(previousSync, true)
    }
  },
)
