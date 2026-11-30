import { createContext } from 'react'

import type { QuickAccessMode } from '@workspace/client-core/commands/palette'
import type { PlatformCommandBus } from '@/keymap/providers/bus-context'
import type { PlatformKeyBinding } from '@/keymap/types'
import type { PendingChordLabel } from '@shaulavo/hotkeys'
import type { WindowKeymap } from '@/keymap/state/window-keymap'
import type { FocusTargetToken } from '@/lib/focus/state/service'

export type PaletteScope = {
  readonly mode: QuickAccessMode
  /** Search text to restore when the scope is popped; `null` closes the palette. */
  readonly returnSearch: string | null
}

export type CommandContextValue = {
  readonly bindings: readonly PlatformKeyBinding[]
  readonly bus: PlatformCommandBus
  readonly keymap: WindowKeymap
  readonly closePalette: (restoreOrigin: boolean) => void
  readonly paletteOpen: boolean
  readonly paletteOrigin: FocusTargetToken | null
  readonly paletteScope: PaletteScope | null
  readonly paletteSearch: string
  readonly pendingChord: PendingChordLabel | null
  readonly popPaletteScope: () => void
  readonly setPaletteOpen: (open: boolean) => void
  readonly setPaletteSearch: (search: string) => void
}

export const CommandContext = createContext<CommandContextValue | null>(null)
