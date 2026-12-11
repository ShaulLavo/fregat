import { act, renderHook, waitFor } from '@testing-library/react'
import { createChatOwner } from '@workspace/client-core/chat/owner'
import { DEFAULT_SETTING_VALUES } from '@workspace/contracts'
import { onTestFinished, vi } from 'vitest'

import { useChatShellSubscription } from '@/features/chat/hooks/use-chat-shell-subscription'
import { createOrchestrationRpcClient } from '@/lib/chat-session/transport/orchestration-rpc-client'
import { writeBootMirror } from '@/lib/application/settings-boot-mirror'
import { environmentClientFor } from '@/lib/environments/client'
import { queryClientFor } from '@/lib/environments/state/query-clients'
import { FakeOrchestrationSocket } from '@workspace/client-core/test/orchestration-socket'
import { TEST_ENVIRONMENT_ID } from '../../../../../test/factories/chat'
import { expect, test } from '../../../../../test/fixtures'

test('a hidden page opens no socket until it shows again', async () => {
  const shell = await renderShellHiddenAfterFailure()

  // The supervisor's next attempt waits on the page, not on a socket.
  await waitFor(() => expect(shell.attempts()).toBe(2))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(shell.sockets).toHaveLength(1)

  shell.visibility.mockReturnValue('visible')
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await waitFor(() => expect(shell.sockets).toHaveLength(2))
})

test('a hidden page that delivers session notifications keeps reconnecting', async () => {
  writeBootMirror({ ...DEFAULT_SETTING_VALUES, 'chat.notificationMode': 'notifications' })
  onTestFinished(() => writeBootMirror(DEFAULT_SETTING_VALUES))
  const shell = await renderShellHiddenAfterFailure()

  await waitFor(() => expect(shell.sockets).toHaveLength(2))
  expect(document.visibilityState).toBe('hidden')
})

async function renderShellHiddenAfterFailure() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const sockets: FakeOrchestrationSocket[] = []
  const origin = 'http://hidden-page.test'
  const rpc = createOrchestrationRpcClient({
    origin,
    createSocket: () => {
      const socket = new FakeOrchestrationSocket()
      sockets.push(socket)
      return socket
    },
  })
  let attempts = 0
  const openStream = rpc.openStream.bind(rpc)
  vi.spyOn(rpc, 'openStream').mockImplementation((input) => {
    attempts += 1
    return openStream(input)
  })
  const transport = createChatOwner({
    client: environmentClientFor(origin),
    environmentId: TEST_ENVIRONMENT_ID,
    queryClient: queryClientFor(origin),
    rpc,
  })
  const view = renderHook(() => useChatShellSubscription(transport))
  onTestFinished(() => {
    view.unmount()
    transport.dispose()
    rpc.close()
    visibility.mockRestore()
  })
  await waitFor(() => expect(sockets).toHaveLength(1))
  act(() => sockets[0]!.open())

  visibility.mockReturnValue('hidden')
  act(() => sockets[0]!.transportFailure())
  return { attempts: () => attempts, sockets, visibility }
}
