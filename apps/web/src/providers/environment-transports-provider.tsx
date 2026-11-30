import { useEffect, type ReactNode } from 'react'
import { EnvironmentConnectionsContext } from '@/lib/environments/state/connections-context'
import type { EnvironmentConnections } from '@/state/environment-connections'
import { AuthDialog } from '@/features/environments/components/auth-dialog'

export function EnvironmentTransportsProvider({
  connections,
  children,
}: {
  readonly connections: EnvironmentConnections
  readonly children: ReactNode
}) {
  useEffect(() => {
    connections.start()
    return connections.stop
  }, [connections])
  return (
    <EnvironmentConnectionsContext value={connections}>
      {children}
      <AuthDialog />
    </EnvironmentConnectionsContext>
  )
}
