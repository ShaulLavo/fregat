import { selectWorktreeAtPath } from '@workspace/client-core/chat/selectors'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toaster } from '@workspace/ui/components/sonner'
import { toast } from 'sonner'
import { FixWithAgentButton } from '@/components/feedback/fix-with-agent-button'
import { bindErrorToastAction, toastError } from '@/lib/error-feedback/toast-error'

import { useChatInputDraftStore } from '@/features/chat/state/chat-input-draft-store'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'
import { createAgentErrorActions } from '@/lib/error-feedback/fix-with-agent'
import { createTestNavigation } from '../../../test/factories/navigation'
import { onTestFinished } from 'vitest'
import {
  createFederationHarness,
  registerFederatedProject,
} from '../../../test/factories/federation'
import { expect, test } from '../../../test/fixtures'
import { renderWithProviders } from '../../../test/render'

test.for(['button', 'toast'] as const)(
  'Fix with AI from a %s opens a new chat draft in the workspace on screen',
  async (surface, { server }) => {
    const h = await createFederationHarness(server)
    await registerFederatedProject(h.serverA, h.clientA, 'A')
    await h.application.openEnvironmentWorkspaceRoot(h.descriptorA.environmentId, 'repo')
    const navigation = createTestNavigation({ application: h.application })
    const { fixWithAgent } = createAgentErrorActions(navigation)
    onTestFinished(navigation.dispose)
    onTestFinished(bindErrorToastAction(fixWithAgent))
    onTestFinished(() => void toast.dismiss())

    const report = {
      message: 'The server uses an incompatible protocol version.',
      title: 'Connect machine',
    }
    renderWithProviders(
      surface === 'button' ? <FixWithAgentButton error={report} /> : <Toaster />,
      { application: h.application, connections: h.connections, navigation },
    )
    await waitFor(() =>
      expect(
        selectWorktreeAtPath(
          selectChatProjectionSlice(useChatProjectionStore.getState(), h.descriptorA.environmentId),
          'repo',
        ),
      ).toBeDefined(),
    )
    if (surface === 'toast') toastError(report.title, { description: report.message })
    await userEvent.click(await screen.findByRole('button', { name: 'Fix with AI' }))

    await waitFor(() => {
      const address = navigation.currentAddress()
      expect(address.chat ?? address.document).toMatch(/^t\/draft-/)
    })
    const drafts = Object.values(useChatInputDraftStore.getState().draftsByKey)
    const draft = drafts.find((entry) => entry.prompt.includes('title: Connect machine'))
    expect(draft?.identity?.rootPath).toBe('repo')
    expect(draft?.prompt).toContain('message: The server uses an incompatible protocol version.')
    expect(draft?.prompt).toContain('logs: bun run logs --since')
  },
)

test('with no workspace open it keeps the report out of chat', async ({ server }) => {
  const h = await createFederationHarness(server)
  const navigation = createTestNavigation({ application: h.application })
  onTestFinished(navigation.dispose)
  const { canOpenAgentChat, fixWithAgent } = createAgentErrorActions(navigation)
  renderWithProviders(<div />, {
    application: h.application,
    connections: h.connections,
    navigation,
  })
  const draftsBefore = Object.keys(useChatInputDraftStore.getState().draftsByKey)

  expect(canOpenAgentChat()).toBe(false)
  await expect(fixWithAgent({ message: 'boom' })).resolves.not.toBe('chat')
  expect(Object.keys(useChatInputDraftStore.getState().draftsByKey)).toEqual(draftsBefore)
})
