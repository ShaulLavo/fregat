import { createContext, useContext, type ReactNode } from 'react'

export const CommandPaletteContext = createContext<ReactNode | null>(null)

export function CommandPalette() {
  return useContext(CommandPaletteContext)
}
