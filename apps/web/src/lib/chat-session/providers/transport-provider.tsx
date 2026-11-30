import { useStore } from 'zustand'
import type { ReactNode } from 'react'
import { Spinner } from '@workspace/ui/components/spinner'
import { useEnvironmentId } from '@/lib/environments/hooks/use-environment-id'
import { activeTransports } from '@/lib/chat-session/state/active-transports'
import { ChatTransportContext } from '@/lib/chat-session/providers/transport-context'

export function ChatTransportProvider({ children }: { readonly children: ReactNode }) {
  const environmentId = useEnvironmentId()
  const transport = useStore(
    activeTransports,
    (transports) => transports.get(environmentId) ?? null,
  )
  if (!transport)
    return (
      <div className='grid h-full min-h-0 place-content-center'>
        <Spinner size='lg' label='Connecting chat' />
      </div>
    )
  return <ChatTransportContext value={transport}>{children}</ChatTransportContext>
}
