import type { ContextUsage } from '@workspace/client-core/chat/context-usage'
import type { ScopedSessionRef } from '@workspace/contracts'
import { ContextUsageRing } from '@/features/chat/components/composer/context-usage-ring'
import { SessionAgentChip } from '@/features/chat/components/providers/session-agent-chip'
import { SessionControls } from '@/features/chat/components/providers/session-controls'
import { useSettingValue } from '@/hooks/use-setting-value'

export function ChatStageHeaderDetails({
  contextUsage,
  rootPath,
  sessionRef,
  worktreePath,
}: {
  readonly contextUsage: ContextUsage | null
  readonly rootPath: string
  readonly sessionRef: ScopedSessionRef | null
  readonly worktreePath: string | null
}) {
  const meterEnabled = useSettingValue('chat.contextWindowMeterEnabled')
  return (
    <>
      {meterEnabled && contextUsage ? (
        <ContextUsageRing sessionRef={sessionRef} usage={contextUsage} />
      ) : null}
      {sessionRef ? <SessionAgentChip sessionRef={sessionRef} /> : null}
      {sessionRef ? (
        <SessionControls rootPath={worktreePath ?? rootPath} sessionRef={sessionRef} />
      ) : null}
    </>
  )
}
