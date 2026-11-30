import { useMutation } from '@tanstack/react-query'
import { sessionIdSchema } from '@workspace/contracts'
import * as v from 'valibot'

import { notifyChatCommandError } from '@/lib/chat-session/utils/notify-command-error'
import { startPullRequestSession } from '@/features/chat-mode/transport/pull-request-session'
import { chatModeMutationKeys } from '@/features/chat-mode/utils/mutation-keys'
import { useNavigation } from '@/hooks/use-navigation'

/** Starts a session on a pull request's head, in its own worktree, and opens it. */
export function useStartPullRequestSessionMutation() {
  const { openChat } = useNavigation()
  return useMutation({
    mutationFn: startPullRequestSession,
    mutationKey: chatModeMutationKeys.pullRequestSession(),
    onError: (error, input) => {
      if (!input.signal.aborted)
        notifyChatCommandError(error, 'Could not start from the pull request')
    },
    onSuccess: (result, input) => {
      if (input.signal.aborted) return
      return openChat({
        environmentId: input.environmentId,
        sessionId: v.parse(sessionIdSchema, result.sessionId),
        surface: 'main',
      })
    },
  })
}
