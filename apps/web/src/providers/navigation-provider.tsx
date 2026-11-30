import { createAgentErrorActions } from '@/lib/error-feedback/fix-with-agent'
import { AgentErrorActionsContext } from '@/lib/error-feedback/agent-error-actions-context'
import { useEffect, useMemo, type ReactNode } from 'react'
import { RouterProvider } from '@tanstack/react-router'
import { NavigationContext } from '@/lib/navigation/context'
import type { Navigation } from '@/state/navigation'

export function NavigationProvider({
  navigation,
  children,
}: {
  readonly navigation: Navigation
  readonly children: ReactNode
}) {
  const errorActions = useMemo(() => createAgentErrorActions(navigation), [navigation])

  useEffect(() => {
    const flush = () => navigation.router.history.flush()
    window.addEventListener('pagehide', flush)
    return () => {
      flush()
      window.removeEventListener('pagehide', flush)
    }
  }, [navigation])
  return (
    <NavigationContext value={navigation}>
      <RouterProvider router={navigation.router} />
      <AgentErrorActionsContext value={errorActions}>{children}</AgentErrorActionsContext>
    </NavigationContext>
  )
}
