import { useSyncExternalStore } from 'react'
import { useOpenCheckpointDiffDocument } from '@/features/chat/hooks/timeline/use-open-checkpoint-diff-document'
import { useChatModeSession } from '@/features/chat-mode/providers/session-context'
import { useNavigation } from '@/hooks/use-navigation'
import { useSessionDiffScope } from '@/lib/chat-session/hooks/use-session-diff-scope'

export function useChatModeDiffScope() {
  const { activeSession, transport } = useChatModeSession()
  const { openCheckpointDiff } = useOpenCheckpointDiffDocument()
  const navigation = useNavigation()
  const navigationPending = useSyncExternalStore(
    navigation.subscribe,
    () => navigation.getSnapshot().status === 'pending',
  )
  return useSessionDiffScope({
    environmentId: transport.environmentId,
    sessionId: activeSession.sessionId,
    navigationPending,
    openCheckpointDiff,
    setDiffScope: (scope, ref) => void navigation.setDiffScope(scope, ref),
  })
}
