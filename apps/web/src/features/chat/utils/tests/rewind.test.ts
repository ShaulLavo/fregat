import { createCheckpointRevertCommand } from '@workspace/client-core/chat/commands'
import { inProcessOrchestrationSocketFactory } from '@workspace/client-core/test/in-process-orchestration-socket'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { awaitRewind, prepareRewindAttachments } from '@/features/chat/utils/timeline/rewind'
import { test, expect } from '../../../../../test/fixtures'
import {
  makeSessionDomainFixture,
  DOMAIN_SESSION,
} from '../../../../../test/factories/session-domain'

test.each([false, true])(
  'waits for the real engine result, restoreFiles=%s',
  async (restoreFiles) => {
    const previousEnvironments = useEnvironmentsStore.getState()
    const fixture = await makeSessionDomainFixture({ providerRuntime: true })
    useEnvironmentsStore.setState({ entries: {}, connectionByOrigin: {} })
    useEnvironmentsStore.getState().recordDescriptor(fixture.server.origin, fixture.descriptor)
    const transport = createChatSessionRuntime(fixture.server.origin, {
      createSocket: inProcessOrchestrationSocketFactory({
        app: fixture.server.app,
        clientOrigin: fixture.server.origin,
      }),
    })
    transport.start()
    try {
      const registration = await fixture.register()
      await fixture.createSession(registration.result!.worktreeId)
      await fixture.startTurn()
      await fixture.engine.providerRuntimeIdle()
      const before = await fixture.engine.sessionDetailSnapshot(DOMAIN_SESSION)
      const beforeMessages = before.page.rows
        .filter((row) => row.kind === 'message')
        .map((row) => row.message)
      const release = transport.retainSessionDetail(DOMAIN_SESSION)
      const command = createCheckpointRevertCommand({
        sessionId: DOMAIN_SESSION,
        turnCount: 0,
        restoreFiles,
      })
      await fixture.dispatch(command)
      if (restoreFiles) {
        await expect(awaitRewind(transport, command)).rejects.toThrow('its own worktree')
        const after = await fixture.engine.sessionDetailSnapshot(DOMAIN_SESSION)
        expect(
          after.page.rows.filter((row) => row.kind === 'message').map((row) => row.message),
        ).toEqual(beforeMessages)
        release()
        return
      }
      const completion = await awaitRewind(transport, command)
      expect(completion.commandId).toBe(command.commandId)
      expect(completion.status).toBe('reverted')
      const after = await fixture.engine.sessionDetailSnapshot(DOMAIN_SESSION)
      expect(after.page.rows.filter((row) => row.kind === 'message')).toEqual([])
      const message = beforeMessages.find((entry) => entry.role === 'user')!
      await expect(
        prepareRewindAttachments(
          {
            ...message,
            attachments: [
              {
                id: 'image',
                name: 'image.png',
                type: 'image',
                mimeType: 'image/png',
                sizeBytes: 1,
              },
            ],
          },
          'https://unused.invalid',
          8,
        ),
      ).rejects.toThrow('more than 8 attachments')
      release()
    } finally {
      transport.close()
      useEnvironmentsStore.setState(previousEnvironments, true)
      await fixture.server.cleanup()
    }
  },
)
