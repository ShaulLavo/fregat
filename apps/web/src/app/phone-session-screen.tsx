import { ChatConversationStage } from '@/app/chat-conversation-stage'
import { SessionHeader } from '@/features/phone/components/session-header'

/** One session: its timeline and a composer that stays above the keyboard. */
export function SessionScreen() {
  return <ChatConversationStage Header={SessionHeader} />
}
