import { StrictMode } from 'react'
import { act } from '@testing-library/react'
import { ChatTransportProvider } from '@/lib/chat-session/providers/transport-provider'
import { useChatTransport } from '@/lib/chat-session/hooks/use-chat-transport'
import { registerChatTransport } from '@/lib/chat-session/state/active-transports'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { activeServerOrigin } from '@/lib/environments/client'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { selectServerConnection } from '@workspace/client-core/environments/state/store'
import { expect, test } from '../../../../../test/fixtures'
import { renderWithProviders } from '../../../../../test/render'

function TransportProbe() {
  const transport = useChatTransport()
  return <span>{transport.closed ? 'closed' : 'ready'}</span>
}

test('StrictMode and workbench unmount preserve the application-owned transport until disconnect', () => {
  const transport = createChatSessionRuntime(activeServerOrigin())
  const disconnect = registerChatTransport(transport)
  const view = renderWithProviders(
    <StrictMode>
      <ChatTransportProvider>
        <TransportProbe />
      </ChatTransportProvider>
    </StrictMode>,
  )
  expect(view.getByText('ready')).toBeTruthy()
  view.unmount()
  expect(transport.closed).toBe(false)
  disconnect()
  expect(transport.closed).toBe(true)
})

test('identity drift keeps the retained chat readable', () => {
  const previous = useEnvironmentsStore.getState()
  const origin = activeServerOrigin()
  const transport = createChatSessionRuntime(origin)
  const disconnect = registerChatTransport(transport)
  const view = renderWithProviders(
    <ChatTransportProvider>
      <TransportProbe />
    </ChatTransportProvider>,
  )
  try {
    act(() => {
      useEnvironmentsStore.setState({
        connectionByOrigin: {
          ...previous.connectionByOrigin,
          [origin]: {
            ...selectServerConnection(previous, origin),
            phase: 'identity-drift',
            expected: transport.environmentId,
            received: 'replacement',
          },
        },
      })
    })
    view.rerender(
      <ChatTransportProvider>
        <TransportProbe />
      </ChatTransportProvider>,
    )
    expect(view.getByText('ready')).toBeTruthy()
  } finally {
    view.unmount()
    disconnect()
    useEnvironmentsStore.setState(previous, true)
  }
})
