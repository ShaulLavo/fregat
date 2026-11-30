import { ChatModeSessionProvider } from '@/features/chat-mode/components/session-provider'
import { PhoneSessionStack } from '@/app/phone-session-stack'
import { Start } from '@/features/phone/components/start'
import type { ShellProps } from '@/lib/platform/shell/utils/props'

/** The phone's own composition of the chat features: a stack of screens, not a narrowed workbench. */
export function PhoneShell({ children, rootPath }: ShellProps) {
  if (rootPath === null) return <Start>{children}</Start>
  return (
    <ChatModeSessionProvider editorRootPath={rootPath}>
      <PhoneSessionStack rootPath={rootPath} />
    </ChatModeSessionProvider>
  )
}
