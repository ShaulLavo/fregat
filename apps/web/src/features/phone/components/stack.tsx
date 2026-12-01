import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'
import { useSessionCheckoutRefresh } from '@/features/chat-mode/hooks/use-session-checkout-refresh'
import { useRouteMainChat, useRoutePhoneScreen } from '@/lib/navigation/route-selection'
import { Frame } from '@/features/phone/components/frame'
import { Screen } from '@/features/phone/components/screen'
import { useBackAction } from '@/features/phone/hooks/use-back-action'
import { useBackClosesSheet } from '@/features/phone/hooks/use-back-closes-sheet'
import { useLongPressMenus } from '@/features/phone/hooks/use-long-press-menus'
import { useStart } from '@/features/phone/hooks/use-start'
import { BackContext } from '@/features/phone/providers/back-context'
import { phoneLevel } from '@/features/phone/utils/level'
import type { ScreenProps, SessionScreenLoader } from '@/features/phone/utils/screen-query'

/** One screen at a time, chosen by the address, so the browser's Back gesture walks the stack. */
export function Stack({
  diffScope,
  loadSession,
  rootPath,
  session,
}: ScreenProps & { readonly loadSession: SessionScreenLoader }) {
  const layout = useEditorWorkspaceState((state) => state.uiMode)
  const selection = useRouteMainChat((state) => state.selection.kind)
  const screen = useRoutePhoneScreen()
  const level = phoneLevel(selection, screen)
  const back = useBackAction(level, selection)
  useSessionCheckoutRefresh()
  useBackClosesSheet()
  useStart()
  useLongPressMenus()

  return (
    <BackContext value={back}>
      <Frame focusLayout={layout}>
        <Screen
          diffScope={diffScope}
          level={level}
          loadSession={loadSession}
          rootPath={rootPath}
          session={session}
        />
      </Frame>
    </BackContext>
  )
}
