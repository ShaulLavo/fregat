import type { ComponentType } from 'react'
import { ChatStage } from '@/features/chat-mode/components/chat-stage'
import type { StageHeaderProps } from '@/features/chat-mode/components/stage-header'
import { useChatModeSession } from '@/features/chat-mode/providers/session-context'
import { ChatDraftView } from '@/features/chat/components/chat-draft-view'
import { ChatView } from '@/features/chat/components/chat-view'

export function ChatConversationStage({
  Header,
}: {
  readonly Header: ComponentType<StageHeaderProps>
}) {
  const selected = useChatModeSession()
  return (
    <ChatStage Header={Header} selected={selected} Draft={ChatDraftView} Conversation={ChatView} />
  )
}
