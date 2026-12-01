import { act } from '@testing-library/react'
import { test, expect } from '../../../../../test/fixtures'
import { renderHookWithProviders } from '../../../../../test/render'
import {
  makeSessionDomainFixture,
  DOMAIN_SESSION,
} from '../../../../../test/factories/session-domain'
import { inProcessOrchestrationSocketFactory } from '@workspace/client-core/test/in-process-orchestration-socket'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { useCheckpointRewind } from '@/features/chat/hooks/timeline/use-checkpoint-rewind'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { useChatInputDraftStore } from '@/features/chat/state/chat-input-draft-store'

test('rewinds through the hook using confirmed machine identity and restores the captured draft', async () => {
  const fixture = await makeSessionDomainFixture({ providerRuntime: true })
  useEnvironmentsStore.getState().recordDescriptor(fixture.server.origin, fixture.descriptor)
  const transport = createChatSessionRuntime(fixture.server.origin, {
    createSocket: inProcessOrchestrationSocketFactory({
      app: fixture.server.app,
      clientOrigin: fixture.server.origin,
    }),
  })
  transport.start()
  try {
    const registered = await fixture.register()
    await fixture.createSession(registered.result!.worktreeId)
    await fixture.startTurn()
    await fixture.engine.providerRuntimeIdle()
    const detail = await fixture.engine.sessionDetailSnapshot(DOMAIN_SESSION)
    const message = detail.page.rows
      .filter((row) => row.kind === 'message')
      .map((row) => row.message)
      .find((entry) => entry.role === 'user')!
    const release = transport.retainSessionDetail(DOMAIN_SESSION)
    const target = {
      environmentId: fixture.descriptor.environmentId,
      draftKey: DOMAIN_SESSION,
      rootPath: fixture.main,
    }
    const drafts = useChatInputDraftStore.getState()
    drafts.setPrompt(target, 'Keep my draft')
    const hook = renderHookWithProviders(() => useCheckpointRewind(transport, DOMAIN_SESSION))
    await act(() =>
      hook.result.current.mutateAsync({ target, message, turnCount: 0, restoreFiles: false }),
    )
    expect(drafts.getDraft(target).prompt).toBe(`${message.text}\n\nKeep my draft`)
    const after = await fixture.engine.sessionDetailSnapshot(DOMAIN_SESSION)
    expect(after.page.rows.filter((row) => row.kind === 'message')).toEqual([])
    release()
    hook.unmount()
    drafts.clearDraft(target)
  } finally {
    transport.close()
    await fixture.server.cleanup()
  }
})
