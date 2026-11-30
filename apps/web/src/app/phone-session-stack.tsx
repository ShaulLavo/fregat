import { useChatModeDiffScope } from '@/app/use-chat-mode-diff-scope'
import { useChatModeSession } from '@/features/chat-mode/providers/session-context'
import { Stack } from '@/features/phone/components/stack'

export function PhoneSessionStack({ rootPath }: { readonly rootPath: string }) {
  // Keep the diff selection current while the Changes screen is closed.
  const diffScope = useChatModeDiffScope()
  const session = useChatModeSession()
  return (
    <Stack diffScope={diffScope} loadSession={loadSession} rootPath={rootPath} session={session} />
  )
}

function loadSession() {
  return import('@/app/phone-session-screen').then((module) => module.SessionScreen)
}
