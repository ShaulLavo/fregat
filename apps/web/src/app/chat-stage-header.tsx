import {
  StageHeader,
  type StageHeaderProps,
} from '@/features/chat-mode/components/stage/stage-header'
import { useChatModeSession } from '@/features/chat-mode/providers/session-context'
import { ChatStageHeaderDetails } from '@/features/chat/components/stage-header-details'

export function ChatStageHeader(props: StageHeaderProps) {
  const { rootPath } = useChatModeSession()
  const { contextUsage, session } = props
  return (
    <StageHeader
      {...props}
      details={
        <ChatStageHeaderDetails
          contextUsage={contextUsage}
          rootPath={rootPath}
          sessionRef={session?.ref ?? null}
          worktreePath={session?.worktreePath ?? null}
        />
      }
    />
  )
}
