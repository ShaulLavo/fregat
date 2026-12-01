import type { ReactNode } from 'react'

import { ChatDraftRail } from '@/features/chat/components/draft/chat-draft-rail'
import { useSessionMenuActions } from '@/app/use-session-menu-actions'
import { SessionSlotsContext, type SessionMenuOutletProps } from '@/components/session-slots'
import { SessionRename } from '@/features/chat-mode/components/lifecycle/session-rename'
import { MenuSurface } from '@/keymap/menus/components/surface'
import { sessionActionsMenu } from '@/keymap/menus/utils/session-actions-menu'

function ProductSessionMenu({
  anchor,
  buildMenu = sessionActionsMenu,
  onOpenChange,
  returnFocusTo,
  session,
  surface,
}: SessionMenuOutletProps) {
  const actions = useSessionMenuActions(session, surface)
  return (
    <MenuSurface
      anchor={anchor}
      className='w-56'
      menu={buildMenu(actions)}
      open={anchor !== null}
      onOpenChange={onOpenChange}
      returnFocusTo={returnFocusTo}
      surface='chat.session'
    />
  )
}

const slots = { Menu: ProductSessionMenu, Rename: SessionRename, Drafts: ChatDraftRail }

export function SessionSlotsProvider({ children }: { readonly children: ReactNode }) {
  return <SessionSlotsContext value={slots}>{children}</SessionSlotsContext>
}
