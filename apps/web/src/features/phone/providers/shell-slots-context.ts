import { createContext, type ComponentType } from 'react'

type PhoneShellSlots = {
  readonly warmOverlays: () => void
  readonly UpdateStatus: ComponentType
}

export const PhoneShellSlotsContext = createContext<PhoneShellSlots | null>(null)
