import {
  StageHeader,
  type StageHeaderProps,
} from '@/features/chat-mode/components/stage/stage-header'
import { useChatModeSession } from '@/features/chat-mode/providers/session-context'
import { ContextUsageRing } from '@/features/chat/components/composer/context-usage-ring'
import { SessionAgentChip } from '@/features/chat/components/providers/session-agent-chip'
import { SessionControls } from '@/features/chat/components/providers/session-controls'
import { useSettingValue } from '@/hooks/use-setting-value'

export function ChatStageHeader(props: StageHeaderProps) {
  const { rootPath } = useChatModeSession()
  const meterEnabled = useSettingValue('chat.contextWindowMeterEnabled')
  const { contextUsage, session } = props
  return (
    <StageHeader
      {...props}
      details={
        <>
          {meterEnabled && contextUsage ? (
            <ContextUsageRing sessionRef={session?.ref ?? null} usage={contextUsage} />
          ) : null}
          {session ? <SessionAgentChip sessionRef={session.ref} /> : null}
          {session ? (
            <SessionControls rootPath={session.worktreePath ?? rootPath} sessionRef={session.ref} />
          ) : null}
        </>
      }
    />
  )
}
