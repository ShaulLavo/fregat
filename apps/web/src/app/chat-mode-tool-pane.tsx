import type { ComponentProps } from 'react'
import { useChatModeDiffScope } from '@/app/use-chat-mode-diff-scope'
import { ToolPane } from '@/features/chat-mode/components/stage/tool-pane'

export function ChatModeToolPane(props: Omit<ComponentProps<typeof ToolPane>, 'diffScope'>) {
  // Reconcile the saved diff scope even when another tab is visible.
  const diffScope = useChatModeDiffScope()
  return <ToolPane {...props} diffScope={diffScope} />
}
