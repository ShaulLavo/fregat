import type { ScopedSessionRef } from '@workspace/contracts'
import { useMutationState } from '@tanstack/react-query'
import { EmptyState } from '@workspace/ui/components/empty-state'
import { LoadingState } from '@workspace/ui/components/loading-state'

import { McpSignInFinish } from '@/components/mcp-sign-in-finish'
import { McpServerRow } from '@/features/chat/components/providers/mcp-server-row'
import { useApproveMcpServer } from '@/features/chat/hooks/providers/use-approve-mcp-server'
import { useReconnectMcpServer } from '@/features/chat/hooks/providers/use-reconnect-mcp-server'
import { useSetMcpSessionOff } from '@/features/chat/hooks/providers/use-set-mcp-session-off'
import type { useSessionMcp } from '@/features/chat/hooks/providers/use-session-mcp'
import { useSignInMcpServer } from '@/features/chat/hooks/providers/use-sign-in-mcp-server'
import { sessionClient } from '@/features/chat/transport/session-tools'
import { chatMutationKeys } from '@/features/chat/utils/mutation-keys'
import { errorMessage } from '@/lib/errors/error-message'

export function SessionMcpList({
  mcp,
  sessionRef,
}: {
  readonly mcp: ReturnType<typeof useSessionMcp>
  readonly sessionRef: ScopedSessionRef
}) {
  const approve = useApproveMcpServer(sessionRef)
  const reconnect = useReconnectMcpServer(sessionRef)
  const signIn = useSignInMcpServer(sessionRef)
  const sessionOff = useSetMcpSessionOff(sessionRef)
  const reconnecting = useMutationState({
    filters: {
      mutationKey: chatMutationKeys.reconnectMcpServer(
        sessionRef.environmentId,
        sessionRef.sessionId,
      ),
      status: 'pending',
    },
    select: (mutation) => mutation.state.variables,
  })
  const signingIn = useMutationState({
    filters: {
      mutationKey: chatMutationKeys.signInMcpServer(sessionRef.environmentId, sessionRef.sessionId),
      status: 'pending',
    },
    select: (mutation) => mutation.state.variables,
  })
  const approving = useMutationState({
    filters: {
      mutationKey: chatMutationKeys.approveMcpServer(
        sessionRef.environmentId,
        sessionRef.sessionId,
      ),
      status: 'pending',
    },
    select: (mutation) => mutation.state.variables,
  })
  const switching = useMutationState({
    filters: {
      mutationKey: chatMutationKeys.setMcpSessionOff(
        sessionRef.environmentId,
        sessionRef.sessionId,
      ),
      status: 'pending',
    },
    select: (mutation) => (mutation.state.variables as { name: string } | undefined)?.name,
  })
  const busy = approving.concat(reconnecting, signingIn, switching)

  if (mcp.isPending)
    return (
      <LoadingState label='Loading MCP servers' className='p-(--density-row-padding-x)'>
        <div aria-hidden='true' className='skeleton-sweep h-3 w-40 rounded-md' />
      </LoadingState>
    )
  if (mcp.isError)
    return (
      <EmptyState
        align='start'
        title={errorMessage(mcp.error, 'MCP servers could not be read.')}
        tone='error'
      />
    )
  if (!mcp.data.running) return <EmptyState align='start' title='The session is not running.' />
  if (mcp.data.servers.length === 0) return <EmptyState align='start' title='No MCP servers' />

  const started = signIn.isSuccess && signIn.data.attemptId ? signIn.data : null
  return mcp.data.servers.map((server) => (
    <McpServerRow
      busy={busy.includes(server.name)}
      canReconnect={mcp.data.canReconnect}
      canSignIn={mcp.data.canSignIn}
      key={server.name}
      onApprove={() => approve.mutate(server.name)}
      onReconnect={() => reconnect.mutate(server.name)}
      onSignIn={() => signIn.mutate(server.name)}
      onSessionOffChange={(off) => sessionOff.mutate({ name: server.name, off })}
      server={server}
      sessionOff={
        mcp.data.canTurnOff && server.status !== 'unapproved'
          ? mcp.data.off.includes(server.name)
          : null
      }
      signInPanel={
        started?.attemptId && signIn.variables === server.name ? (
          <McpSignInFinish
            attemptId={started.attemptId}
            authorizationUrl={started.authorizationUrl}
            client={sessionClient(sessionRef)}
            name={server.name}
            onSignedIn={() => void mcp.refetch()}
          />
        ) : null
      }
    />
  ))
}
