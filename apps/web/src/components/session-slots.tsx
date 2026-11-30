import { createContext, useContext, type ComponentType } from 'react'

import type { SessionRailItem, SessionRailProject } from '@workspace/client-core/chat/rail/model'
import type { EnvironmentId } from '@workspace/contracts'
import type { Menu } from '@/keymap/menus/utils/model'
import type { SessionActionsMenuContext } from '@/keymap/menus/utils/session-actions-menu'
import type { MenuAnchor } from '@/keymap/menus/utils/virtual-anchor'
import type { SessionRenameSurface } from '@/lib/session-history/state/rename-store'

export type SessionMenuOutletProps = {
  readonly anchor: MenuAnchor | null
  readonly onOpenChange: (open: boolean) => void
  readonly returnFocusTo?: () => HTMLElement | null
  readonly session: SessionRailItem
  readonly surface: SessionRenameSurface
  readonly buildMenu?: (actions: SessionActionsMenuContext) => Menu
}

export type SessionRenameFieldProps = {
  readonly className: string
  readonly session: SessionRailItem
}

export type RecoverableDraftsProps = {
  readonly projects: readonly SessionRailProject[]
  readonly scope: string | null
  readonly machineFilter: EnvironmentId | null
  readonly query: string
  readonly archived: boolean
}

type SessionSlots = {
  readonly Menu: ComponentType<SessionMenuOutletProps>
  readonly Rename: ComponentType<SessionRenameFieldProps>
  readonly Drafts: ComponentType<RecoverableDraftsProps>
}

export const SessionSlotsContext = createContext<SessionSlots | null>(null)

export function SessionMenuOutlet(props: SessionMenuOutletProps) {
  const slots = useContext(SessionSlotsContext)
  return slots ? <slots.Menu {...props} /> : null
}

export function SessionRenameField(props: SessionRenameFieldProps) {
  const slots = useContext(SessionSlotsContext)
  return slots ? <slots.Rename {...props} /> : null
}

export function RecoverableDrafts(props: RecoverableDraftsProps) {
  const slots = useContext(SessionSlotsContext)
  return slots ? <slots.Drafts {...props} /> : null
}
