import { SessionRail } from '@/features/chat-mode/components/rail/session-rail'
import { useChatModeSession } from '@/features/chat-mode/providers/session-context'

export function ChatModeRail() {
  const session = useChatModeSession()
  return <SessionRail session={session} />
}
