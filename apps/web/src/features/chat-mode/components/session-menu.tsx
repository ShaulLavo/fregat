import { useSessionMenuBuilder } from '@/features/chat-mode/hooks/use-session-menu'
import type { SessionRailItem } from '@workspace/client-core/chat/rail/model'
import { SessionMenuOutlet } from '@/components/session-slots'
import type { MenuAnchor } from '@/keymap/menus/utils/virtual-anchor'

export function SessionMenu({
  anchor,
  onOpenChange,
  returnFocusTo,
  session,
}: {
  readonly anchor: MenuAnchor
  readonly onOpenChange: (open: boolean) => void
  readonly returnFocusTo: () => HTMLElement | null
  readonly session: SessionRailItem
}) {
  const buildMenu = useSessionMenuBuilder(session)

  return (
    <SessionMenuOutlet
      anchor={anchor}
      buildMenu={buildMenu}
      onOpenChange={onOpenChange}
      returnFocusTo={returnFocusTo}
      session={session}
      surface='rail'
    />
  )
}
